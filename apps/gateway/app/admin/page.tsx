import { byProvider, drainTraces, getRuntime, overview, recentTraces, shadowComparisons, spendByTeam, timeline } from "@tomato/core";
import { ago, inr, ms, pct } from "@/lib/format";
import { TraceTable } from "@/components/trace-table";

export const dynamic = "force-dynamic";

const WINDOWS = { "1": "last hour", "24": "last 24 h", "168": "last 7 days" } as const;
const BUCKET_S: Record<number, number> = { 1: 120, 24: 1800, 168: 4 * 3600 };

/**
 * The dashboard (M7). Drains queued traces first so the numbers are current; then every figure is one SQL query.
 * @param props.searchParams - h: the time window in hours (1, 24 or 168).
 * @returns The page.
 */
export default async function Dashboard({ searchParams }: { searchParams: Promise<{ h?: string }> }) {
  const h = (await searchParams).h ?? "24";
  const hours = Number(h in WINDOWS ? h : "24");
  const rt = getRuntime();
  const drained = await drainTraces(rt.queue, rt.db).catch(() => 0);
  const [o, teams, provs, line, errors, shadows, breakers] = await Promise.all([
    overview(rt.db, hours),
    spendByTeam(rt.db, hours),
    byProvider(rt.db, hours),
    timeline(rt.db, hours, BUCKET_S[hours]),
    recentTraces(rt.db, { errorsOnly: true, limit: 10 }),
    shadowComparisons(rt.db, 10),
    Promise.all(rt.providers.map(async (p) => ({ name: p.name, model: p.model, configured: p.available, state: await rt.breaker.status(p.name).catch(() => "unknown") }))),
  ]);
  const max = Math.max(1, ...line.map((b) => b.requests));

  return (
    <main>
      <h1>Dashboard</h1>
      <p className="muted small">
        {Object.entries(WINDOWS).map(([k, label]) => (
          <span key={k}>{k === String(hours) ? <b>{label}</b> : <a href={`/admin?h=${k}`}>{label}</a>} · </span>
        ))}
        {drained ? `${drained} new traces just loaded from the queue` : "queue empty"}
      </p>

      <div className="tiles">
        <Tile v={String(o.requests)} l="requests" />
        <Tile v={pct(o.errorRate)} l={`error rate (${o.errors} × 5xx)`} />
        <Tile v={ms(o.p50Ms)} l="latency p50" />
        <Tile v={ms(o.p95Ms)} l="latency p95" />
        <Tile v={ms(o.overheadP95Ms)} l="gateway overhead p95" />
        <Tile v={ms(o.ttftP50Ms)} l="time to first token p50" />
        <Tile v={inr(o.spendInr)} l={`spend (${o.tokens.toLocaleString()} tokens)`} />
        <Tile v={pct(o.cacheHitRate)} l={`cache hit rate (${o.cacheHits})`} />
        <Tile v={String(o.fallbacks)} l="fallbacks" />
      </div>

      <h2>Requests over time <span className="muted small">({BUCKET_S[hours]! / 60}-minute buckets; amber = had errors; hover for p95)</span></h2>
      <div className="chart">
        {line.map((b) => (
          <div key={b.bucket} className={b.errors ? "err" : ""} style={{ height: `${(b.requests / max) * 100}%` }} title={`${new Date(b.bucket).toLocaleString()}: ${b.requests} requests, ${b.errors} errors, p95 ${b.p95Ms} ms`} />
        ))}
      </div>

      <h2>Spend by team</h2>
      <table>
        <thead><tr><th>Team</th><th className="num">Requests</th><th className="num">Errors</th><th className="num">Tokens</th><th className="num">Spend</th></tr></thead>
        <tbody>
          {teams.map((t) => (
            <tr key={t.teamId}>
              <td><a href={`/admin/teams/${t.teamId}`}>{t.name}</a></td>
              <td className="num">{t.requests}</td><td className="num">{t.errors}</td><td className="num">{t.tokens.toLocaleString()}</td><td className="num">{inr(t.spendInr)}</td>
            </tr>
          ))}
          {!teams.length && <tr><td colSpan={5} className="muted">No traffic yet.</td></tr>}
        </tbody>
      </table>

      <h2>Providers</h2>
      <table>
        <thead><tr><th>Provider</th><th>Model</th><th>Breaker</th><th className="num">Requests</th><th className="num">Errors</th><th className="num">p50</th><th className="num">p95</th><th className="num">Spend</th></tr></thead>
        <tbody>
          {breakers.map((b) => {
            const s = provs.find((p) => p.provider === b.name);
            return (
              <tr key={b.name}>
                <td>{b.name}{!b.configured && <span className="muted small"> (no key)</span>}</td>
                <td className="small">{b.model}</td>
                <td><span className={b.state === "closed" ? "pill ok" : b.state === "open" ? "pill bad" : "pill warn"}>{b.state}</span></td>
                <td className="num">{s?.requests ?? 0}</td><td className="num">{s?.errors ?? 0}</td>
                <td className="num">{ms(s?.p50Ms)}</td><td className="num">{ms(s?.p95Ms)}</td><td className="num">{inr(s?.spendInr ?? 0)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <h2>Recent errors</h2>
      <TraceTable rows={errors} />

      <h2>Shadow traffic <span className="muted small">(G3: same request sent to a second provider after responding)</span></h2>
      <table>
        <thead><tr><th>When</th><th>Primary</th><th>Shadow</th><th className="num">Primary ms</th><th className="num">Shadow ms</th><th>Primary answer</th><th>Shadow answer</th></tr></thead>
        <tbody>
          {shadows.map((s: any) => (
            <tr key={s.request_id}>
              <td className="small">{ago(s.created_at)}</td><td>{s.primary_provider ?? "–"}</td><td>{s.shadow_provider}</td>
              <td className="num">{s.primary_ms ?? "–"}</td><td className="num">{s.shadow_ms}</td>
              <td className="small">{s.primary_text}</td><td className="small">{s.shadow_text}</td>
            </tr>
          ))}
          {!shadows.length && <tr><td colSpan={7} className="muted">Set a shadow provider on a team to compare providers on real traffic.</td></tr>}
        </tbody>
      </table>
    </main>
  );
}

/**
 * One headline number.
 * @param props.v - The value.
 * @param props.l - Its label.
 * @returns The tile.
 */
function Tile({ v, l }: { v: string; l: string }) {
  return (
    <div className="tile">
      <div className="v">{v}</div>
      <div className="l">{l}</div>
    </div>
  );
}

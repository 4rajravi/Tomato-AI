import { getRuntime, getTrace } from "@tomato/core";
import { inrMicro, statusPill } from "@/lib/format";

export const dynamic = "force-dynamic";

/**
 * One trace in full: numbers, attempts, guardrails and the redacted request and reply.
 * @param props.params - id: the request id.
 * @returns The page.
 */
export default async function TraceDetail({ params }: { params: Promise<{ id: string }> }) {
  const id = decodeURIComponent((await params).id);
  const t = await getTrace(getRuntime().db, id);
  if (!t) return <main><h1>Trace not found</h1></main>;
  const attempts = (typeof t.attempts === "string" ? JSON.parse(t.attempts) : t.attempts) as any[];
  return (
    <main>
      <h1>Trace <code>{t.request_id}</code></h1>
      <p>
        <span className={statusPill(t.status)}>{t.status}</span> · {new Date(t.created_at).toLocaleString()} · team <a href={`/admin/teams/${t.team_id}`}>{t.team_id}</a>
        {t.session_id && <> · session <a href={`/admin/traces?session=${encodeURIComponent(t.session_id)}`}>{t.session_id}</a></>}
      </p>
      <div className="tiles">
        <div className="tile"><div className="v">{t.latency_ms} ms</div><div className="l">total latency</div></div>
        <div className="tile"><div className="v">{t.provider_ms} ms</div><div className="l">waiting on providers</div></div>
        <div className="tile"><div className="v">{t.overhead_ms} ms</div><div className="l">gateway overhead</div></div>
        <div className="tile"><div className="v">{t.ttft_ms ?? "–"}</div><div className="l">time to first token (ms)</div></div>
        <div className="tile"><div className="v">{inrMicro(t.cost_inr_micro)}</div><div className="l">{t.prompt_tokens} in + {t.completion_tokens} out tokens ({t.usage_source})</div></div>
      </div>
      <h2>Routing</h2>
      <p>
        Route <code>{t.route}</code>, policy <b>{t.policy}</b>, answered by <b>{t.provider ?? "nobody"}</b> {t.model && <code>({t.model})</code>}
        {t.fallback && <span className="pill warn">fallback</span>} {t.cache !== "miss" && <span className="pill ok">cache: {t.cache}</span>}
        {t.ab_variant && <span className="pill">A/B: {t.ab_variant}</span>} {t.prompt_ref && <span className="pill">prompt {t.prompt_ref}</span>}
      </p>
      <table>
        <thead><tr><th>#</th><th>Provider</th><th>Model</th><th>Result</th><th className="num">ms</th><th>Detail</th></tr></thead>
        <tbody>
          {attempts.map((a, i) => (
            <tr key={i}>
              <td>{i + 1}</td><td>{a.provider}</td><td className="small">{a.model}</td>
              <td><span className={a.status === "ok" ? "pill ok" : a.status === "skipped" ? "pill warn" : "pill bad"}>{a.status}{a.httpStatus ? ` ${a.httpStatus}` : ""}</span></td>
              <td className="num">{a.latencyMs}</td><td className="small">{a.error ?? ""}</td>
            </tr>
          ))}
          {!attempts.length && <tr><td colSpan={6} className="muted">No provider call (cache hit or refused before routing).</td></tr>}
        </tbody>
      </table>
      <h2>Guardrails</h2>
      <pre>{JSON.stringify(t.guardrails, null, 2)}</pre>
      <h2>Request (last user message, redacted)</h2>
      <pre>{t.request_preview || "–"}</pre>
      <h2>Response (redacted)</h2>
      <pre>{t.response_preview || "–"}</pre>
      {t.error && (<><h2>Error</h2><pre>{t.error}</pre></>)}
    </main>
  );
}

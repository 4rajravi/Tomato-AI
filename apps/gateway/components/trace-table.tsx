import { ago, inrMicro, statusPill } from "@/lib/format";

/**
 * A table of traces linking to each trace's detail page.
 * @param props.rows - Trace rows from the database.
 * @returns The table.
 */
export function TraceTable({ rows }: { rows: Record<string, any>[] }) {
  return (
    <table>
      <thead><tr><th>When</th><th>Status</th><th>Team</th><th>Route</th><th>Provider</th><th>Cache</th><th className="num">Latency</th><th className="num">Cost</th><th>Request (redacted)</th></tr></thead>
      <tbody>
        {rows.map((t) => (
          <tr key={t.request_id}>
            <td className="small"><a href={`/admin/traces/${encodeURIComponent(t.request_id)}`}>{ago(t.created_at)}</a></td>
            <td><span className={statusPill(t.status)}>{t.status}</span>{t.fallback && <span className="pill warn">fallback</span>}{t.shadow && <span className="pill">shadow</span>}</td>
            <td className="small">{t.team_id}</td>
            <td className="small">{t.route}{t.prompt_ref ? ` · ${t.prompt_ref}` : ""}</td>
            <td className="small">{t.provider ?? "–"}</td>
            <td className="small">{t.cache}</td>
            <td className="num">{t.latency_ms} ms</td>
            <td className="num">{inrMicro(t.cost_inr_micro)}</td>
            <td className="small">{(t.request_preview ?? "").slice(0, 120)}{t.error ? <div className="pill bad">{String(t.error).slice(0, 100)}</div> : null}</td>
          </tr>
        ))}
        {!rows.length && <tr><td colSpan={9} className="muted">Nothing here.</td></tr>}
      </tbody>
    </table>
  );
}

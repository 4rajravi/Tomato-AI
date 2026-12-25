import { getRuntime } from "@tomato/core";
import { CreateKeyForm } from "@/components/forms";
import { ago, inrMicro } from "@/lib/format";
import { setKey, updateTeam } from "../../actions";

export const dynamic = "force-dynamic";

/**
 * One team's settings form and its API keys.
 * @param props.params - id: the team id.
 * @returns The page.
 */
export default async function TeamPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const rt = getRuntime();
  const team = await rt.store.getTeam(id);
  if (!team) return <main><h1>Team not found</h1></main>;
  const [keys, spend] = await Promise.all([rt.store.listKeys(id), rt.limits.getSpend(id)]);
  const providers = rt.providers.filter((p) => p.name !== "mock");

  return (
    <main>
      <h1>{team.name}</h1>
      <p className="muted small">
        {team.id} · spent {inrMicro(spend.inrMicro)} and {spend.tokens.toLocaleString()} tokens this month ·{" "}
        <a href={`/admin/traces?team=${team.id}`}>traces</a>
      </p>

      <h2>Settings</h2>
      <form action={updateTeam} className="card">
        <input type="hidden" name="id" value={team.id} />
        <div className="row">
          <label>Name<input type="text" name="name" defaultValue={team.name} /></label>
          <label>
            Policy for "auto"
            <select name="policy" defaultValue={team.defaultPolicy}>
              <option>cheapest</option><option>fastest</option><option>quality</option>
            </select>
          </label>
          <label>Monthly budget ₹<input type="number" step="0.01" min={0} name="budget_inr" defaultValue={team.budgetInrMicro === null ? "" : team.budgetInrMicro / 1e6} /></label>
          <label>Monthly token budget<input type="number" min={0} name="budget_tokens" defaultValue={team.budgetTokens ?? ""} /></label>
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <label style={{ flex: 1 }}>Blocked topics (comma-separated)<input type="text" name="blocked_topics" defaultValue={team.blockedTopics.join(", ")} /></label>
        </div>
        <h3>Semantic cache</h3>
        <div className="row">
          <label>On<input type="checkbox" name="cache_enabled" defaultChecked={team.cache.enabled} /></label>
          <label>Similarity threshold (0.5-1)<input type="number" step="0.01" min={0.5} max={1} name="cache_threshold" defaultValue={team.cache.threshold} /></label>
          <label>Time to live (seconds)<input type="number" min={10} name="cache_ttl_s" defaultValue={team.cache.ttlSeconds} /></label>
        </div>
        <h3>Shadow traffic and A/B routing</h3>
        <div className="row">
          <label>
            Shadow provider (copy of every non-stream request)
            <select name="shadow_provider" defaultValue={team.shadowProvider ?? ""}>
              <option value="">off</option>
              {providers.map((p) => <option key={p.name} value={p.name}>{p.name}{p.available ? "" : " (no key)"}</option>)}
            </select>
          </label>
          <label>
            A/B: send
            <input type="number" min={0} max={100} name="ab_percent" defaultValue={team.ab?.percent ?? 0} style={{ width: 80 }} />
          </label>
          <label>
            % of "auto" traffic to
            <select name="ab_provider" defaultValue={team.ab?.provider ?? ""}>
              <option value="">off</option>
              {providers.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
            </select>
          </label>
        </div>
        <p><button>Save (takes effect on the next request)</button></p>
      </form>

      <h2>API keys</h2>
      <table>
        <thead><tr><th>Key</th><th>Status</th><th className="num">Requests / min</th><th>Created</th><th></th></tr></thead>
        <tbody>
          {keys.map((k) => (
            <tr key={k.id}>
              <td><code>{k.keyPrefix}…</code></td>
              <td><span className={k.status === "active" ? "pill ok" : "pill bad"}>{k.status}</span></td>
              <td className="num">
                <form action={setKey} className="inline">
                  <input type="hidden" name="key_id" value={k.id} /><input type="hidden" name="team_id" value={team.id} />
                  <input type="number" name="rpm" defaultValue={k.rpm} min={1} style={{ width: 80 }} /> <button className="secondary">Set</button>
                </form>
              </td>
              <td className="small">{ago(k.createdAt)}</td>
              <td>
                <form action={setKey} className="inline">
                  <input type="hidden" name="key_id" value={k.id} /><input type="hidden" name="team_id" value={team.id} />
                  <input type="hidden" name="status" value={k.status === "active" ? "revoked" : "active"} />
                  <button className="secondary">{k.status === "active" ? "Revoke" : "Re-activate"}</button>
                </form>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="card"><CreateKeyForm teamId={team.id} /></div>
    </main>
  );
}

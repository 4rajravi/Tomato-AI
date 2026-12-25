import { getRuntime } from "@tomato/core";
import { CreateTeamForm } from "@/components/forms";
import { ago, inrMicro } from "@/lib/format";

export const dynamic = "force-dynamic";

/**
 * Lists teams with their spend, and the New team form.
 * @returns The page.
 */
export default async function Teams() {
  const rt = getRuntime();
  const teams = await rt.store.listTeams();
  const spend = await Promise.all(teams.map((t) => rt.limits.getSpend(t.id).catch(() => ({ inrMicro: 0, tokens: 0 }))));
  return (
    <main>
      <h1>Teams</h1>
      <p className="muted">Each team has API keys, a monthly budget, a routing policy for model "auto", blocked topics and cache settings.</p>
      <h2>New team</h2>
      <CreateTeamForm />
      <h2>All teams</h2>
      <table>
        <thead><tr><th>Name</th><th>Policy</th><th className="num">Keys</th><th className="num">Spent this month</th><th className="num">Budget</th><th>Blocked topics</th><th>Created</th></tr></thead>
        <tbody>
          {teams.map((t, i) => (
            <tr key={t.id}>
              <td><a href={`/admin/teams/${t.id}`}>{t.name}</a><div className="muted small">{t.id}</div></td>
              <td>{t.defaultPolicy}</td>
              <td className="num">{t.keyCount}</td>
              <td className="num">{inrMicro(spend[i]!.inrMicro)}</td>
              <td className="num">{t.budgetInrMicro === null ? "none" : inrMicro(t.budgetInrMicro)}</td>
              <td className="small">{t.blockedTopics.join(", ")}</td>
              <td className="small">{ago(t.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}

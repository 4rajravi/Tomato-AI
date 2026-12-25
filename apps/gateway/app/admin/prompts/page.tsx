import { getRuntime } from "@tomato/core";
import { AutoRefresh } from "@/components/auto-refresh";
import { ago, inr, pct } from "@/lib/format";
import { addVersion, createPrompt, loadDemo, promote, startEval } from "../actions";

export const dynamic = "force-dynamic";

/**
 * Prompt registry and evals (M6): versions, promote, add a version, run and read evals.
 * Promote changes what callers get on their next request, with no deploy.
 * @returns The page.
 */
export default async function Prompts() {
  const rt = getRuntime();
  const [prompts, datasets, runs] = await Promise.all([rt.prompts.list(), rt.evals.listDatasets(), rt.evals.listRuns()]);
  const models = rt.providers.filter((p) => p.name !== "mock" && p.available);

  return (
    <main>
      <h1>Prompts &amp; evals</h1>
      <p className="muted">
        Call a prompt by name: <code>{`{"model":"auto","prompt":{"id":"order-intent","variables":{"shop":"Tomato"}},"messages":[...]}`}</code>.
        The live version is rendered and sent as the system message.
      </p>
      {runs.some((r) => r.status === "running") && <AutoRefresh />}
      {!prompts.length && (
        <form action={loadDemo} className="card">
          <p>No prompts yet. Load the demo: an intent classifier with a vague v1 (live) and an explicit v2, plus 8 labelled test messages.</p>
          <button>Load demo prompt and dataset</button>
        </form>
      )}

      {prompts.map((p) => {
        const ds = datasets.filter((d) => d.promptId === p.id);
        const pr = runs.filter((r) => r.promptId === p.id);
        return (
          <section key={p.id} className="card">
            <h2 style={{ marginTop: 0 }}><code>{p.id}</code> <span className="muted small">{p.description}</span></h2>
            <table>
              <thead><tr><th>Version</th><th>Template</th><th>Notes</th><th></th></tr></thead>
              <tbody>
                {p.versions.map((v) => (
                  <tr key={v.version}>
                    <td>v{v.version} {v.version === p.liveVersion && <span className="pill ok">live</span>}</td>
                    <td><pre style={{ margin: 0 }}>{v.template}</pre></td>
                    <td className="small">{v.notes}<div className="muted">{ago(v.createdAt)}</div></td>
                    <td>
                      {v.version !== p.liveVersion && (
                        <form action={promote}>
                          <input type="hidden" name="id" value={p.id} /><input type="hidden" name="version" value={v.version} />
                          <button>Promote to live</button>
                        </form>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <details>
              <summary>Add a version</summary>
              <form action={addVersion}>
                <input type="hidden" name="id" value={p.id} />
                <textarea name="template" placeholder="Template, with {{variables}}" required />
                <div className="row"><label>Notes<input type="text" name="notes" /></label><button>Add (not live until promoted)</button></div>
              </form>
            </details>

            <h3>Run an eval</h3>
            {ds.length ? (
              <form action={startEval} className="row">
                <input type="hidden" name="prompt_id" value={p.id} />
                <label>Dataset<select name="dataset_id">{ds.map((d) => <option key={d.id} value={d.id}>{d.name} ({d.cases.length} cases)</option>)}</select></label>
                <label>Versions<span>{p.versions.map((v) => <label key={v.version} style={{ display: "inline", marginRight: 8 }}><input type="checkbox" name="versions" value={v.version} defaultChecked={v.version >= p.versions.length - 1} /> v{v.version}</label>)}</span></label>
                <label>Models<span>{models.map((m, i) => <label key={m.name} style={{ display: "inline", marginRight: 8 }}><input type="checkbox" name="models" value={m.name} defaultChecked={i < 2} /> {m.name}</label>)}</span></label>
                <button>Run</button>
              </form>
            ) : <p className="muted small">No dataset for this prompt.</p>}

            {pr.map((r) => (
              <div key={r.id} style={{ marginTop: 12 }}>
                <p className="small">
                  Run {ago(r.createdAt)}: v{r.versions.join(", v")} × {r.models.join(", ")} —{" "}
                  <span className={r.status === "done" ? "pill ok" : r.status === "failed" ? "pill bad" : "pill warn"}>{r.status}</span> {r.error}
                </p>
                {r.summary.length > 0 && (
                  <table>
                    <thead><tr><th>Version</th><th>Model</th><th className="num">Accuracy</th><th className="num">Passed</th><th className="num">Latency p50</th><th className="num">Cost / case</th><th className="num">Errors</th></tr></thead>
                    <tbody>
                      {r.summary.map((s) => {
                        const best = Math.max(...r.summary.map((x) => x.accuracy));
                        return (
                          <tr key={`${s.version}-${s.model}`}>
                            <td>v{s.version}</td><td>{s.model}</td>
                            <td className="num">{s.accuracy === best ? <b>{pct(s.accuracy)}</b> : pct(s.accuracy)}</td>
                            <td className="num">{s.passed}/{s.cases}</td><td className="num">{s.p50Ms} ms</td><td className="num">{inr(s.avgCostInr)}</td><td className="num">{s.errors}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
                {r.results.length > 0 && (
                  <details>
                    <summary className="small">Every answer</summary>
                    <table>
                      <thead><tr><th>v</th><th>Model</th><th>Case</th><th>Expected</th><th>Output</th><th>Pass</th></tr></thead>
                      <tbody>
                        {r.results.map((x, i) => (
                          <tr key={i}>
                            <td>v{x.version}</td><td>{x.model}</td><td className="small">{ds.find((d) => d.id === r.datasetId)?.cases[x.caseIndex]?.input}</td>
                            <td className="small">{ds.find((d) => d.id === r.datasetId)?.cases[x.caseIndex]?.expected}</td>
                            <td className="small">{x.error ?? x.output.slice(0, 160)}</td><td>{x.pass ? "✅" : "❌"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </details>
                )}
              </div>
            ))}
          </section>
        );
      })}

      <h2>New prompt</h2>
      <form action={createPrompt} className="card">
        <div className="row">
          <label>Id (lowercase, dashes)<input type="text" name="id" pattern="[a-z0-9][a-z0-9-]{1,63}" required /></label>
          <label style={{ flex: 1 }}>Description<input type="text" name="description" /></label>
        </div>
        <textarea name="template" placeholder="You are a helpful assistant for {{shop}}." required />
        <div className="row"><label>Notes<input type="text" name="notes" /></label><button>Create (v1 is live)</button></div>
      </form>
    </main>
  );
}

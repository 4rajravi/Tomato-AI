import { getRuntime } from "@tomato/core";

export const dynamic = "force-dynamic";

export default function Home() {
  const { providers } = getRuntime();
  return (
    <main>
      <h1>Tomato AI Gateway</h1>
      <p>OpenAI-compatible LLM gateway. Point any OpenAI SDK at <code>{"<this url>/v1"}</code> with a team API key.</p>
      <h2>Providers</h2>
      <ul>
        {providers.map((p) => (
          <li key={p.name}>
            <b>{p.name}</b> ({p.model}): {p.available ? "configured" : "no API key"}
          </li>
        ))}
      </ul>
      <h2>Endpoints</h2>
      <ul>
        <li><code>POST /v1/chat/completions</code></li>
        <li><code>GET /v1/models</code></li>
        <li><code>GET /v1/usage</code>: month-to-date spend for your key's team</li>
        <li><code>GET /api/health</code>: providers and circuit-breaker state</li>
        <li><code>POST /api/eval/team</code> and <code>GET /api/eval/providers</code> (when EVAL_HOOKS_ENABLED=true)</li>
      </ul>
    </main>
  );
}

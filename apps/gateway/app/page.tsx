import { getRuntime } from "@tomato/core";

export const dynamic = "force-dynamic";

const PAGES = [
  ["/admin", "Dashboard", "Latency p50/p95, error rate, spend by team, cache hit rate, breakers and shadow traffic."],
  ["/admin/teams", "Teams", "Keys, budgets, rate limits, routing policy, blocked topics, cache, shadow and A/B settings."],
  ["/admin/prompts", "Prompts & evals", "Versioned prompts, v1 vs v2 eval runs across models, promote without a deploy."],
  ["/admin/traces", "Traces", "Every request with its attempts, guardrails and redacted text."],
  ["/agent", "Refund agent", "A tool-using support agent that calls this gateway like any other client."],
] as const;

/**
 * The landing page: what the gateway is, how to call it, the pages, providers and API.
 * @returns The page.
 */
export default function Home() {
  const { providers } = getRuntime();
  const real = providers.filter((p) => p.name !== "mock");
  return (
    <main>
      <section className="hero">
        <h1>Tomato AI Gateway</h1>
        <p>One OpenAI-compatible API in front of several LLM providers, with routing, fallback, budgets, guardrails, a semantic cache and tracing.</p>
        <div className="cta">
          <a className="primary" href="/admin">Open dashboard</a>
          <a className="ghost" href="/agent">Try the refund agent</a>
        </div>
      </section>

      <h2>Use it from any OpenAI SDK</h2>
      <pre><code>{`const client = new OpenAI({ baseURL: "<this url>/v1", apiKey: "tmt_..." });
await client.chat.completions.create({ model: "auto", messages: [{ role: "user", content: "Hello" }], stream: true });`}</code></pre>

      <h2>Pages</h2>
      <div className="grid3">
        {PAGES.map(([href, title, text]) => (
          <a key={href} href={href} className="card">
            <b>{title}</b>
            <span className="muted small">{text}</span>
          </a>
        ))}
      </div>

      <h2>Providers</h2>
      <table>
        <thead><tr><th>Provider</th><th>Model</th><th>Status</th></tr></thead>
        <tbody>
          {real.map((p) => (
            <tr key={p.name}>
              <td>{p.name}</td><td><code>{p.model}</code></td>
              <td><span className={p.available ? "pill ok" : "pill"}>{p.available ? "configured" : "no API key"}</span></td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>API</h2>
      <table>
        <thead><tr><th>Endpoint</th><th>What it does</th></tr></thead>
        <tbody>
          <tr><td><code>POST /v1/chat/completions</code></td><td>Chat with streaming, tools, JSON schema and registry prompts</td></tr>
          <tr><td><code>GET /v1/models</code>, <code>GET /v1/usage</code></td><td>Accepted model names; month-to-date spend for your key&apos;s team</td></tr>
          <tr><td><code>GET /api/health</code></td><td>Providers and circuit-breaker state</td></tr>
          <tr><td><code>POST /api/eval/team</code>, <code>GET /api/eval/providers</code></td><td>Test hooks (when enabled)</td></tr>
          <tr><td><code>POST /api/mcp</code></td><td>MCP server: spend by team, top team yesterday, recent errors</td></tr>
          <tr><td className="small muted" colSpan={2}>Headers: <code>X-Tomato-Chaos: fail-provider=groq</code> · <code>X-Tomato-Cache: off</code> · <code>X-Tomato-Session: &lt;id&gt;</code></td></tr>
        </tbody>
      </table>
    </main>
  );
}

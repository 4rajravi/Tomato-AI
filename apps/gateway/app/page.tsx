import { getRuntime } from "@tomato/core";

export const dynamic = "force-dynamic";

export default function Home() {
  const { providers } = getRuntime();
  return (
    <main>
      <h1>Tomato AI Gateway</h1>
      <p>
        OpenAI-compatible LLM gateway. Point any OpenAI SDK at <code>{"<this url>/v1"}</code> with a team API key and use
        <code> model: "auto"</code> to route by the team&apos;s policy.
      </p>
      <h2>Providers</h2>
      <ul>
        {providers.map((p) => (
          <li key={p.name}>
            <b>{p.name}</b> ({p.model}): {p.available ? "configured" : "no API key"}
          </li>
        ))}
      </ul>
      <h2>Pages</h2>
      <ul>
        <li><a href="/admin">Dashboard</a>: p50/p95 latency, error rate, spend by team, cache hit rate, breakers, shadow traffic</li>
        <li><a href="/admin/teams">Teams</a>: keys, budgets, rate limits, routing policy, blocked topics, cache, shadow and A/B settings</li>
        <li><a href="/admin/prompts">Prompts &amp; evals</a>: versioned prompts, eval runs (v1 vs v2 across models), promote without a deploy</li>
        <li><a href="/admin/traces">Traces</a>: every request with its attempts, guardrails and redacted text</li>
        <li><a href="/agent">Refund agent</a>: a tool-using support agent that calls this gateway</li>
      </ul>
      <h2>API</h2>
      <ul>
        <li><code>POST /v1/chat/completions</code>: streaming, tools, <code>response_format</code> JSON schema, <code>{`"prompt": {"id": ..., "variables": {...}}`}</code></li>
        <li>Headers: <code>X-Tomato-Chaos: fail-provider=groq</code>, <code>X-Tomato-Cache: off</code>, <code>X-Tomato-Session: &lt;id&gt;</code></li>
        <li><code>GET /v1/models</code>, <code>GET /v1/usage</code> (month-to-date spend for your key&apos;s team)</li>
        <li><code>GET /api/health</code>: providers and circuit-breaker state</li>
        <li><code>POST /api/eval/team</code> and <code>GET /api/eval/providers</code> (when EVAL_HOOKS_ENABLED=true)</li>
        <li><code>POST /api/mcp</code>: MCP server (spend by team, top team yesterday, errors), admin password as bearer token</li>
      </ul>
    </main>
  );
}

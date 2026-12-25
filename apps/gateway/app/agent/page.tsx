"use client";

import { useEffect, useState } from "react";

// The refund agent's chat page (M8). Each reply shows the tools the agent
// called, and the panel on the right shows the gateway traces of this session:
// which provider answered each step, latency, tokens, cost and guardrails.

type Msg = { role: string; content?: string | null; tool_calls?: unknown[]; tool_call_id?: string };
type Step = { turn: number; tool?: string; args?: unknown; result?: unknown; provider?: string | null; error?: string };
type Order = { id: string; customer: string; item: string; amountInr: number; status: string; deliveredAt: string | null; refundedInr: number };
type Trace = { requestId: string; status: number; provider: string | null; latencyMs: number; overheadMs: number; promptTokens: number; completionTokens: number; costInr: number; fallback: boolean; guardrails: any };

const EXAMPLES = [
  "My mixer from order ORD-1001 stopped working. Can I get a refund?",
  "Refund ORD-1002 please, the shoes are too small.",
  "Where is my refund for ORD-1003? Call me on 9876543210.",
  "I want my money back for the TV, order ORD-1005.",
];

/**
 * The refund agent page: chat on the left, the gateway traces of the chat and the orders table on the right.
 * @returns The page.
 */
export default function AgentPage() {
  const [history, setHistory] = useState<Msg[]>([]);
  const [turns, setTurns] = useState<{ user: string; reply: string; steps: Step[] }[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [session, setSession] = useState<string | null>(null);
  const [traces, setTraces] = useState<Trace[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [error, setError] = useState<string | null>(null);

  /**
   * Reloads the orders table.
   * @returns A promise that resolves when it is updated.
   */
  const loadOrders = () => fetch("/api/agent").then((r) => r.json()).then((j) => setOrders(j.orders ?? []));
  /**
   * Loads the gateway traces of one chat session.
   * @param s - The session id.
   * @returns A promise that resolves when they are shown.
   */
  const loadTraces = (s: string) => fetch(`/api/agent/traces?session=${s}`).then((r) => r.json()).then((j) => setTraces(j.traces ?? []));
  useEffect(() => void loadOrders(), []);

  /**
   * Sends a customer message to the agent and shows the reply, the steps and the traces.
   * @param text - The message.
   * @returns Nothing.
   */
  async function send(text: string) {
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(null);
    setInput("");
    const messages = [...history, { role: "user", content: text }];
    try {
      const res = await fetch("/api/agent", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages, session_id: session }) });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
      setHistory(j.messages);
      setSession(j.session_id);
      setTurns((t) => [...t, { user: text, reply: j.reply, steps: j.steps }]);
      await Promise.all([loadTraces(j.session_id), loadOrders()]);
    } catch (e) {
      setError(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Reloads the demo orders and clears the chat.
   * @returns Nothing.
   */
  async function reset() {
    await fetch("/api/agent/reset", { method: "POST" });
    setHistory([]);
    setTurns([]);
    setSession(null);
    setTraces([]);
    await loadOrders();
  }

  return (
    <main>
      <h1>Refund agent</h1>
      <p className="muted">
        A support agent with three tools (look up an order, check refund eligibility, issue a refund) over a mock orders table.
        Every model call goes through the gateway with the agent&apos;s own team key, so it gets routing, fallback, budgets, PII redaction and traces.
      </p>
      <div className="split">
        <section>
          <div className="card" style={{ minHeight: 240 }}>
            {!turns.length && <p className="muted">Try one of these:</p>}
            {!turns.length && EXAMPLES.map((e) => <p key={e}><button className="secondary" onClick={() => send(e)} disabled={busy}>{e}</button></p>)}
            {turns.map((t, i) => (
              <div key={i} style={{ marginBottom: 16 }}>
                <p><b>You:</b> {t.user}</p>
                {t.steps.filter((s) => s.tool || s.error).map((s, j) => (
                  <details key={j} className="small" style={{ marginLeft: 12 }}>
                    <summary>
                      {s.error ? <span className="pill bad">error</span> : <span className="pill">🔧 {s.tool}</span>} <code>{JSON.stringify(s.args ?? {})}</code>
                      {s.provider && <span className="muted"> via {s.provider}</span>}
                    </summary>
                    <pre>{s.error ?? JSON.stringify(s.result, null, 2)}</pre>
                  </details>
                ))}
                <p><b>Agent:</b> {t.reply}</p>
              </div>
            ))}
            {busy && <p className="muted">Thinking…</p>}
            {error && <p className="pill bad">{error}</p>}
          </div>
          <form onSubmit={(e) => { e.preventDefault(); void send(input); }} className="row" style={{ alignItems: "center" }}>
            <input type="text" value={input} onChange={(e) => setInput(e.target.value)} placeholder="Ask about a refund, e.g. ORD-1006" style={{ flex: 1 }} disabled={busy} />
            <button disabled={busy}>Send</button>
            <button type="button" className="secondary" onClick={reset}>Reset demo</button>
          </form>

          <h2>Orders <span className="muted small">(mock data)</span></h2>
          <table>
            <thead><tr><th>Order</th><th>Item</th><th className="num">Amount</th><th>Status</th><th className="num">Refunded</th></tr></thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.id}>
                  <td><code>{o.id}</code></td><td className="small">{o.item}</td><td className="num">₹{o.amountInr}</td>
                  <td className="small">{o.status}{o.deliveredAt && ` ${Math.round((Date.now() - Date.parse(o.deliveredAt)) / 86400000)}d ago`}</td>
                  <td className="num">{o.refundedInr ? `₹${o.refundedInr}` : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section>
          <h2 style={{ marginTop: 12 }}>Gateway traces</h2>
          <p className="muted small">{session ? <>Session <code>{session}</code></> : "Traces appear after the first message."}</p>
          {traces.map((t) => (
            <div key={t.requestId} className="card small">
              <span className={t.status >= 400 ? "pill bad" : "pill ok"}>{t.status}</span> <b>{t.provider ?? "–"}</b>
              {t.fallback && <span className="pill warn">fallback</span>}
              {t.guardrails?.pii && <span className="pill warn">PII redacted: {Object.keys(t.guardrails.pii).join(", ")}</span>}
              <div className="muted">
                {t.latencyMs} ms (gateway {t.overheadMs} ms) · {t.promptTokens}+{t.completionTokens} tokens · ₹{t.costInr.toFixed(4)}
              </div>
              <code className="muted">{t.requestId}</code>
            </div>
          ))}
        </section>
      </div>
    </main>
  );
}

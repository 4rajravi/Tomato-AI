import { getRuntime, listOrders, listRefunds, newId, runRefundAgent, type ChatMessage } from "@tomato/core";
import { agentGatewayKey, agentSecret } from "@/lib/agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * POST /api/agent: runs the refund agent for one customer message.
 * The agent calls this deployment's own /v1/chat/completions over HTTP with its team key, like any outside client.
 * @param req - {messages, session_id?}; messages must end with a user message.
 * @returns {reply, messages, steps, session_id}; 400 for a bad body, 503 when no agent secret is set.
 */
export async function POST(req: Request) {
  const secret = agentSecret();
  if (!secret) return Response.json({ error: "Set AGENT_SECRET (or ADMIN_PASSWORD) to turn the agent on." }, { status: 503 });
  const body = (await req.json().catch(() => null)) as { messages?: ChatMessage[]; session_id?: string } | null;
  const history = Array.isArray(body?.messages) ? body!.messages.slice(-30) : [];
  if (!history.length || history.at(-1)?.role !== "user") return Response.json({ error: "Send messages ending with a user message." }, { status: 400 });
  // Tool results sent back by the browser are not trusted for anything that
  // matters: issue_refund re-checks every rule against the database itself.

  const sessionId = /^sess_[\w-]{4,40}$/.test(body?.session_id ?? "") ? body!.session_id! : newId("sess");
  const key = await agentGatewayKey(secret);
  const base = process.env.AGENT_GATEWAY_URL ?? new URL(req.url).origin;
  /**
   * Sends one chat body to the gateway as the agent.
   * @param b - The chat body.
   * @returns The gateway's response.
   */
  const call = (b: Record<string, unknown>) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-tomato-session": sessionId },
      body: JSON.stringify(b),
    });

  const result = await runRefundAgent(getRuntime().db, history, sessionId, call);
  return Response.json({ ...result, session_id: sessionId });
}

/**
 * GET /api/agent: the demo orders and the latest refunds, for the agent page.
 * @returns {orders, refunds}.
 */
export async function GET() {
  const db = getRuntime().db;
  const [orders, refunds] = await Promise.all([listOrders(db), listRefunds(db, 10)]);
  return Response.json({ orders, refunds });
}

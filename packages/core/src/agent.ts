import type { Db } from "./db";
import { checkRefundEligibility, HUMAN_REVIEW_ABOVE_INR, issueRefund, lookupOrder, REFUND_WINDOW_DAYS } from "./shop";
import type { ChatMessage } from "./types";

// The refund agent (M8).
//
// A plain tool loop. Each turn:
//   1. send the conversation + tool definitions to the GATEWAY
//      (POST /v1/chat/completions, model "auto", with the agent's own key and
//      an X-Tomato-Session header so all its calls share one trace session);
//   2. if the model asked for tools, run them against the mock orders DB and
//      append the results; go back to 1;
//   3. otherwise the model's text is the answer. At most 6 turns.
//
// Because it goes through the gateway, the agent gets routing, fallback, the
// circuit breaker, budgets, PII redaction and tracing for free.

export const AGENT_SYSTEM_PROMPT = `You are the refund assistant for Tomato, an Indian online store.
Help the customer with refunds for their orders. Rules:
- Always call lookup_order and check_refund_eligibility before promising anything.
- Only call issue_refund when check_refund_eligibility says eligible, for at most maxRefundInr.
- Refund window: ${REFUND_WINDOW_DAYS} days after delivery. Refunds above ₹${HUMAN_REVIEW_ABOVE_INR} go to a human: say so, do not refund.
- If the order is not delivered yet, offer cancellation instead.
- Never ask for or repeat phone numbers, emails, Aadhaar or PAN. Order ids look like ORD-1001.
- Be brief and friendly. Amounts are in rupees (₹).`;

export const AGENT_TOOLS = [
  {
    type: "function",
    function: {
      name: "lookup_order",
      description: "Get an order's item, amount, status and delivery date.",
      parameters: { type: "object", properties: { order_id: { type: "string", description: "e.g. ORD-1001" } }, required: ["order_id"] },
    },
  },
  {
    type: "function",
    function: {
      name: "check_refund_eligibility",
      description: "Check whether an order can be refunded now, and the most that can be refunded.",
      parameters: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
    },
  },
  {
    type: "function",
    function: {
      name: "issue_refund",
      description: "Refund money to the customer. Only after check_refund_eligibility returned eligible: true.",
      parameters: {
        type: "object",
        properties: { order_id: { type: "string" }, amount_inr: { type: "number" }, reason: { type: "string" } },
        required: ["order_id", "amount_inr", "reason"],
      },
    },
  },
];

export interface AgentStep {
  turn: number;
  tool?: string;
  args?: unknown;
  result?: unknown;
  provider?: string | null;
  requestId?: string | null;
  error?: string;
}

export interface AgentResult {
  reply: string;
  messages: ChatMessage[]; // the conversation without the system prompt, to send back next time
  steps: AgentStep[];
}

/** How the agent calls the gateway: takes a chat body, returns the gateway's HTTP response. */
export type GatewayCall = (body: Record<string, unknown>) => Promise<Response>;

const MAX_TURNS = 6;

/**
 * Runs one of the agent's tools against the mock shop.
 * @param db - The database with orders and refunds.
 * @param name - Tool name: lookup_order, check_refund_eligibility or issue_refund.
 * @param args - The tool's arguments as the model sent them.
 * @param sessionId - The chat session, saved with any refund.
 * @returns The tool's result (sent back to the model as JSON), or {error} for an unknown tool.
 */
export async function runTool(db: Db, name: string, args: any, sessionId: string): Promise<unknown> {
  switch (name) {
    case "lookup_order":
      return (await lookupOrder(db, args?.order_id)) ?? { error: "Order not found." };
    case "check_refund_eligibility":
      return checkRefundEligibility(db, args?.order_id);
    case "issue_refund":
      return issueRefund(db, args?.order_id, args?.amount_inr, args?.reason ?? "", sessionId);
    default:
      return { error: `Unknown tool ${name}` };
  }
}

/**
 * Runs the refund agent's tool loop for one customer message, at most 6 model turns.
 * @param db - The database with orders and refunds.
 * @param history - The conversation so far, without the system prompt, ending with the new customer message.
 * @param sessionId - Groups all the agent's gateway calls into one trace session.
 * @param call - Sends a chat body to the gateway.
 * @returns The reply text, the updated conversation and every step taken (tool calls and which provider answered).
 */
export async function runRefundAgent(db: Db, history: ChatMessage[], sessionId: string, call: GatewayCall): Promise<AgentResult> {
  const messages: ChatMessage[] = [{ role: "system", content: AGENT_SYSTEM_PROMPT }, ...history];
  const steps: AgentStep[] = [];

  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    const res = await call({ model: "auto", messages, tools: AGENT_TOOLS, max_tokens: 1500 });
    const provider = res.headers.get("x-tomato-provider");
    const requestId = res.headers.get("x-request-id");
    const json = (await res.json().catch(() => null)) as any;
    if (!res.ok) {
      const error = json?.error?.message ?? `gateway returned ${res.status}`;
      steps.push({ turn, provider, requestId, error });
      return { reply: `Sorry, I couldn't finish that (${error}).`, messages: messages.slice(1), steps };
    }
    const msg = json.choices?.[0]?.message ?? {};
    const toolCalls: any[] = msg.tool_calls ?? [];
    messages.push({ role: "assistant", content: msg.content ?? null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });

    if (!toolCalls.length) {
      steps.push({ turn, provider, requestId });
      return { reply: msg.content ?? "", messages: messages.slice(1), steps };
    }
    for (const tc of toolCalls) {
      let args: unknown = {};
      try {
        args = JSON.parse(tc.function?.arguments || "{}");
      } catch {
        args = { _raw: tc.function?.arguments };
      }
      const result = await runTool(db, tc.function?.name, args, sessionId);
      steps.push({ turn, provider, requestId, tool: tc.function?.name, args, result });
      messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) });
    }
  }
  return { reply: "Sorry, this is taking too many steps. A human colleague will follow up.", messages: messages.slice(1), steps };
}

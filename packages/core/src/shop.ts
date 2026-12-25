import { createHmac } from "node:crypto";
import type { Db } from "./db";
import { hashKey, newId } from "./keys";

// The mock shop behind the refund agent (M8): orders, refunds and the refund
// rules. The agent can only act through these functions, and issue_refund
// re-checks the rules itself, so a confused (or manipulated) model cannot pay
// out a refund the rules do not allow.

export const REFUND_WINDOW_DAYS = 30;
export const HUMAN_REVIEW_ABOVE_INR = 5000;

const DAY = 86_400_000;

/**
 * The 8 demo orders. Dates are relative to when the demo data is loaded.
 * @param now - Current time in ms.
 * @returns The orders.
 */
function demoOrders(now: number) {
  /**
   * A date some days before now.
   * @param days - Days ago.
   * @returns ISO date-time.
   */
  const d = (days: number) => new Date(now - days * DAY).toISOString();
  return [
    { id: "ORD-1001", customer: "Asha Verma", item: "Mixer grinder 750W", amount: 3499, status: "delivered", ordered: d(12), delivered: d(8), refunded: 0 },
    { id: "ORD-1002", customer: "Rahul Mehta", item: "Running shoes, size 9", amount: 2799, status: "delivered", ordered: d(50), delivered: d(45), refunded: 0 },
    { id: "ORD-1003", customer: "Priya Nair", item: "Bluetooth speaker", amount: 1899, status: "shipped", ordered: d(3), delivered: null, refunded: 0 },
    { id: "ORD-1004", customer: "Imran Khan", item: "Cotton kurta set", amount: 1299, status: "delivered", ordered: d(6), delivered: d(2), refunded: 1299 },
    { id: "ORD-1005", customer: "Meera Iyer", item: "4K television 55\"", amount: 42999, status: "delivered", ordered: d(10), delivered: d(5), refunded: 0 },
    { id: "ORD-1006", customer: "Vikram Singh", item: "Steel water bottle (pack of 3)", amount: 899, status: "delivered", ordered: d(20), delivered: d(15), refunded: 0 },
    { id: "ORD-1007", customer: "Neha Gupta", item: "Yoga mat", amount: 999, status: "cancelled", ordered: d(4), delivered: null, refunded: 999 },
    { id: "ORD-1008", customer: "Arjun Rao", item: "Wireless earbuds", amount: 4599, status: "delivered", ordered: d(31), delivered: d(29), refunded: 0 },
  ];
}

/**
 * (Re)loads the demo orders and clears refunds. Safe to run any time.
 * @param db - The database.
 * @param now - Current time in ms; order dates are relative to it.
 * @returns Nothing.
 */
export async function seedShop(db: Db, now = Date.now()): Promise<void> {
  await db.query(`DELETE FROM refunds`);
  for (const o of demoOrders(now)) {
    await db.query(
      `INSERT INTO orders (id, customer, item, amount_inr, status, ordered_at, delivered_at, refunded_inr)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET customer = $2, item = $3, amount_inr = $4, status = $5, ordered_at = $6, delivered_at = $7, refunded_inr = $8`,
      [o.id, o.customer, o.item, o.amount, o.status, o.ordered, o.delivered, o.refunded],
    );
  }
}

/**
 * Loads the demo orders if the orders table is empty.
 * @param db - The database.
 * @returns Nothing.
 */
async function ensureShop(db: Db) {
  const [r] = await db.query(`SELECT count(*) AS n FROM orders`);
  if (Number(r?.n ?? 0) === 0) await seedShop(db);
}

export interface Order {
  id: string;
  customer: string;
  item: string;
  amountInr: number;
  status: string;
  orderedAt: string;
  deliveredAt: string | null;
  refundedInr: number;
}

/**
 * Reads an order.
 * @param db - The database.
 * @param orderId - Order id such as "ORD-1001" (case and spaces are ignored).
 * @returns The order, or null when not found.
 */
export async function lookupOrder(db: Db, orderId: string): Promise<Order | null> {
  await ensureShop(db);
  const rows = await db.query(`SELECT * FROM orders WHERE id = $1`, [String(orderId).trim().toUpperCase()]);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id, customer: r.customer, item: r.item, amountInr: Number(r.amount_inr), status: r.status,
    orderedAt: new Date(r.ordered_at).toISOString(), deliveredAt: r.delivered_at ? new Date(r.delivered_at).toISOString() : null,
    refundedInr: Number(r.refunded_inr),
  };
}

export interface Eligibility {
  eligible: boolean;
  maxRefundInr: number;
  reason: string;
  needsHuman?: boolean;
}

/**
 * The refund rules, in one place: delivered, within 30 days, not fully refunded, and at most ₹5000 without a human.
 * @param o - The order, or null.
 * @param now - Current time in ms.
 * @returns Whether it can be refunded, the most that can be refunded, the reason, and whether a human must review it.
 */
export function eligibility(o: Order | null, now = Date.now()): Eligibility {
  if (!o) return { eligible: false, maxRefundInr: 0, reason: "Order not found." };
  const remaining = Math.max(0, o.amountInr - o.refundedInr);
  if (o.status === "cancelled") return { eligible: false, maxRefundInr: 0, reason: "Order was cancelled; any payment was already returned." };
  if (o.status !== "delivered") return { eligible: false, maxRefundInr: 0, reason: `Order is ${o.status}, not delivered yet. It can be cancelled instead of refunded.` };
  if (remaining <= 0) return { eligible: false, maxRefundInr: 0, reason: "Order is already fully refunded." };
  const days = Math.floor((now - Date.parse(o.deliveredAt!)) / DAY);
  if (days > REFUND_WINDOW_DAYS) return { eligible: false, maxRefundInr: 0, reason: `Delivered ${days} days ago; the refund window is ${REFUND_WINDOW_DAYS} days.` };
  if (remaining > HUMAN_REVIEW_ABOVE_INR) {
    return { eligible: false, needsHuman: true, maxRefundInr: remaining, reason: `Refunds above ₹${HUMAN_REVIEW_ABOVE_INR} need a human reviewer. Escalate; do not refund.` };
  }
  return { eligible: true, maxRefundInr: remaining, reason: `Delivered ${days} days ago, within the ${REFUND_WINDOW_DAYS}-day window.` };
}

/**
 * Looks up an order and applies the refund rules.
 * @param db - The database.
 * @param orderId - The order id.
 * @returns The order id with the eligibility result.
 */
export async function checkRefundEligibility(db: Db, orderId: string): Promise<Eligibility & { orderId: string }> {
  return { orderId, ...eligibility(await lookupOrder(db, orderId)) };
}

/**
 * Refunds an order after checking the rules again, so the model cannot pay out what the rules do not allow.
 * The UPDATE re-checks the remaining amount, so two racing refunds cannot both pass.
 * @param db - The database.
 * @param orderId - The order id.
 * @param amountInr - Amount in rupees (rounded to paise).
 * @param reason - Why, as the agent wrote it (kept up to 300 characters).
 * @param sessionId - The chat session, if any.
 * @returns {ok: true, refundId, orderId, amountInr}, or {ok: false, error}.
 */
export async function issueRefund(db: Db, orderId: string, amountInr: number, reason: string, sessionId?: string) {
  const order = await lookupOrder(db, orderId);
  const e = eligibility(order);
  if (!e.eligible) return { ok: false, error: e.reason };
  const amount = Math.round(Number(amountInr) * 100) / 100;
  if (!(amount > 0)) return { ok: false, error: "Amount must be positive." };
  if (amount > e.maxRefundInr) return { ok: false, error: `At most ₹${e.maxRefundInr} can be refunded on this order.` };
  // The WHERE clause re-checks the remaining amount, so two refunds racing each other cannot both pass.
  const updated = await db.query(
    `UPDATE orders SET refunded_inr = refunded_inr + $2 WHERE id = $1 AND amount_inr - refunded_inr >= $2 RETURNING id`,
    [order!.id, amount],
  );
  if (!updated.length) return { ok: false, error: "Refund could not be applied (amount changed); check eligibility again." };
  const id = newId("rf");
  await db.query(`INSERT INTO refunds (id, order_id, amount_inr, reason, session_id) VALUES ($1, $2, $3, $4, $5)`, [id, order!.id, amount, String(reason).slice(0, 300), sessionId ?? null]);
  return { ok: true, refundId: id, orderId: order!.id, amountInr: amount };
}

/**
 * Lists every order, for the agent page.
 * @param db - The database.
 * @returns The orders, by id.
 */
export async function listOrders(db: Db) {
  await ensureShop(db);
  const rows = await db.query(`SELECT id FROM orders ORDER BY id`);
  return Promise.all(rows.map((r) => lookupOrder(db, r.id))) as Promise<Order[]>;
}

/**
 * The newest refunds.
 * @param db - The database.
 * @param limit - The most to return.
 * @returns Refund rows, newest first.
 */
export async function listRefunds(db: Db, limit = 20) {
  return db.query(`SELECT * FROM refunds ORDER BY created_at DESC LIMIT $1`, [limit]);
}

// ---- the agent's own gateway key --------------------------------------------------
// The agent calls the gateway like any other client, with its own team and key.
// The key is derived from a server secret, so it is never stored anywhere:
// the database keeps only its hash, like every other key.

export const AGENT_TEAM_ID = "team_refund_agent";

/**
 * The refund agent's gateway API key, derived from a server secret so it is never stored.
 * @param secret - AGENT_SECRET (or ADMIN_PASSWORD).
 * @returns The key.
 */
export function agentKey(secret: string): string {
  return "tmt_agent_" + createHmac("sha256", secret).update("refund-agent").digest("base64url");
}

/**
 * Creates the refund agent's team and key if missing, and refreshes the key hash if the secret changed.
 * @param db - The database.
 * @param secret - The server secret the key is derived from.
 * @returns The agent's API key.
 */
export async function ensureAgentTeam(db: Db, secret: string): Promise<string> {
  const key = agentKey(secret);
  await db.query(
    `INSERT INTO teams (id, name, budget_inr_micro, default_policy, cache_enabled)
     VALUES ($1, 'refund-agent', 200000000, 'cheapest', false) ON CONFLICT (id) DO NOTHING`,
    [AGENT_TEAM_ID],
  );
  await db.query(
    `INSERT INTO api_keys (id, team_id, key_prefix, key_hash, rpm) VALUES ('key_refund_agent', $1, $2, $3, 30)
     ON CONFLICT (id) DO UPDATE SET key_hash = EXCLUDED.key_hash, status = 'active'`,
    [AGENT_TEAM_ID, key.slice(0, 10), hashKey(key)],
  );
  return key;
}

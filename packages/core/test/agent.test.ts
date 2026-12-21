import { describe, expect, it } from "vitest";
import { runRefundAgent } from "../src/agent";
import { scoreCase, summarize } from "../src/evals";
import { eligibility, issueRefund, lookupOrder, seedShop } from "../src/shop";
import { testDb } from "./helpers";

describe("refund rules", () => {
  it("applies the window, human review and full-refund rules", async () => {
    const db = testDb();
    await seedShop(db);
    expect(eligibility(await lookupOrder(db, "ORD-1001"))).toMatchObject({ eligible: true, maxRefundInr: 3499 });
    expect(eligibility(await lookupOrder(db, "ord-1002")).reason).toMatch(/window/); // 45 days ago
    expect(eligibility(await lookupOrder(db, "ORD-1003")).reason).toMatch(/not delivered/);
    expect(eligibility(await lookupOrder(db, "ORD-1004")).reason).toMatch(/fully refunded/);
    expect(eligibility(await lookupOrder(db, "ORD-1005"))).toMatchObject({ eligible: false, needsHuman: true });
    expect(eligibility(await lookupOrder(db, "ORD-9999")).reason).toBe("Order not found.");
  });

  it("issue_refund re-checks the rules, so the model cannot overpay", async () => {
    const db = testDb();
    await seedShop(db);
    expect(await issueRefund(db, "ORD-1005", 100, "x")).toMatchObject({ ok: false });
    expect(await issueRefund(db, "ORD-1001", 5000, "x")).toMatchObject({ ok: false });
    expect(await issueRefund(db, "ORD-1001", 3499, "broken")).toMatchObject({ ok: true, amountInr: 3499 });
    expect(await issueRefund(db, "ORD-1001", 1, "again")).toMatchObject({ ok: false }); // now fully refunded
  });
});

describe("refund agent loop", () => {
  it("runs tools until the model answers, through the gateway call", async () => {
    const db = testDb();
    await seedShop(db);
    const replies = [
      { tool_calls: [{ id: "1", type: "function", function: { name: "lookup_order", arguments: '{"order_id":"ORD-1006"}' } }] },
      { tool_calls: [{ id: "2", type: "function", function: { name: "check_refund_eligibility", arguments: '{"order_id":"ORD-1006"}' } }] },
      { tool_calls: [{ id: "3", type: "function", function: { name: "issue_refund", arguments: '{"order_id":"ORD-1006","amount_inr":899,"reason":"leaking"}' } }] },
      { content: "Done: ₹899 refunded for ORD-1006." },
    ];
    const bodies: any[] = [];
    const call = async (body: any) => {
      bodies.push(structuredClone(body));
      const msg = { role: "assistant", content: null, ...replies[bodies.length - 1] };
      return Response.json({ choices: [{ message: msg }] }, { headers: { "x-tomato-provider": "groq", "x-request-id": `req_${bodies.length}` } });
    };
    const r = await runRefundAgent(db, [{ role: "user", content: "ORD-1006 bottle leaks, refund please" }], "sess_1", call);
    expect(r.reply).toBe("Done: ₹899 refunded for ORD-1006.");
    expect(r.steps.map((s) => s.tool ?? "answer")).toEqual(["lookup_order", "check_refund_eligibility", "issue_refund", "answer"]);
    expect(r.steps[2]!.result).toMatchObject({ ok: true, amountInr: 899 });
    expect(bodies[0].tools).toHaveLength(3);
    expect(bodies[3].messages.filter((m: any) => m.role === "tool")).toHaveLength(3);
  });
});

describe("eval scoring", () => {
  it("scores contains/exact and summarises per version and model", () => {
    expect(scoreCase("Label: Refund", { input: "", expected: "refund" })).toBe(true);
    expect(scoreCase("refund please", { input: "", expected: "refund", match: "exact" })).toBe(false);
    const s = summarize([
      { version: 1, model: "groq", caseIndex: 0, output: "", pass: true, latencyMs: 100, costInrMicro: 10 },
      { version: 1, model: "groq", caseIndex: 1, output: "", pass: false, latencyMs: 300, costInrMicro: 30 },
      { version: 2, model: "groq", caseIndex: 0, output: "", pass: true, latencyMs: 50, costInrMicro: 10 },
    ]);
    expect(s[0]).toMatchObject({ version: 1, cases: 2, passed: 1, accuracy: 0.5, p50Ms: 100, avgCostInr: 0.00002 });
    expect(s[1]).toMatchObject({ version: 2, accuracy: 1 });
  });
});

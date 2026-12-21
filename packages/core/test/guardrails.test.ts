import { describe, expect, it } from "vitest";
import { checkReply, findBlockedTopic, redactMessages, redactText, validateJson, verhoeffValid } from "../src/guardrails";

/** Appends the Verhoeff check digit, so tests use numbers that pass Aadhaar's checksum. */
function withCheckDigit(base: string): string {
  for (let d = 0; d <= 9; d++) if (verhoeffValid(base + d)) return base + d;
  throw new Error("unreachable");
}

describe("PII redaction", () => {
  const aadhaar = withCheckDigit("23412341234");

  it("redacts email, phone, Aadhaar and PAN", () => {
    const r = redactText(`Mail ravi.k@example.in, call +91 98765 43210, Aadhaar ${aadhaar.slice(0, 4)} ${aadhaar.slice(4, 8)} ${aadhaar.slice(8)}, PAN ABCPE1234F.`);
    expect(r.text).toBe("Mail [EMAIL], call [PHONE], Aadhaar [AADHAAR], PAN [PAN].");
    expect(r.counts).toEqual({ email: 1, phone: 1, aadhaar: 1, pan: 1 });
  });

  it("leaves 12-digit numbers that fail the Aadhaar checksum alone", () => {
    const bad = aadhaar.slice(0, 11) + ((Number(aadhaar[11]) + 1) % 10);
    expect(redactText(`Order ${bad}`).text).toBe(`Order ${bad}`);
  });

  it("reads Devanagari digits (Hindi PII)", () => {
    const r = redactText("मेरा नंबर ९८७६५४३२१० है");
    expect(r.text).toBe("मेरा नंबर [PHONE] है");
  });

  it("does not touch ordinary numbers or order ids", () => {
    const s = "Order ORD-1042 cost ₹1,299 on 2026-12-21";
    expect(redactText(s)).toEqual({ text: s, counts: {} });
  });

  it("redacts text parts of multi-part messages", () => {
    const { messages, counts } = redactMessages([{ role: "user", content: [{ type: "text", text: "me@x.io" }] }]);
    expect((messages[0]!.content as any)[0].text).toBe("[EMAIL]");
    expect(counts.email).toBe(1);
  });
});

describe("blocked topics", () => {
  it("matches word starts, case-insensitively", () => {
    expect(findBlockedTopic([{ role: "user", content: "Tell me about Cryptocurrency" }], ["crypto"])).toBe("crypto");
    expect(findBlockedTopic([{ role: "user", content: "how do I encrypt a file" }], ["crypto"])).toBeNull();
  });
  it("ignores assistant messages", () => {
    expect(findBlockedTopic([{ role: "assistant", content: "crypto" }], ["crypto"])).toBeNull();
  });
  it("works for Hindi topics", () => {
    expect(findBlockedTopic([{ role: "user", content: "मुझे जुआ के बारे में बताओ" }], ["जुआ"])).toBe("जुआ");
  });
});

describe("JSON schema validation", () => {
  const schema = {
    type: "object",
    properties: { name: { type: "string" }, age: { type: "integer", minimum: 0 }, tags: { type: "array", items: { type: "string" } } },
    required: ["name", "age"],
    additionalProperties: false,
  };
  it("accepts a valid object", () => expect(validateJson({ name: "a", age: 3, tags: ["x"] }, schema)).toEqual([]));
  it("lists every error", () => {
    expect(validateJson({ age: -1, extra: 1, tags: [2] }, schema)).toEqual([
      "$.name: is required",
      "$.age: must be >= 0",
      "$.extra: is not allowed",
      "$.tags[0]: expected string, got integer",
    ]);
  });
  it("parses fenced JSON and reports non-JSON", () => {
    expect(checkReply('```json\n{"name":"a","age":1}\n```', schema)).toEqual([]);
    expect(checkReply("sure! here it is", schema)[0]).toMatch(/not valid JSON/);
  });
});

import type { ChatMessage } from "./types";

// Guardrails (M5). Three checks, all in-process and cheap (no extra network call):
//
//   1. PII redaction: emails, Indian phone numbers, Aadhaar and PAN numbers are
//      replaced with [EMAIL], [PHONE], [AADHAAR], [PAN] BEFORE the request goes
//      to any provider, and before anything is written to a trace.
//      Devanagari digits (०-९) are read as 0-9 first, so "९८७६५४३२१०" is caught too.
//   2. Blocked topics: each team lists topics it never wants answered. A user or
//      system message that mentions one is refused with 400 content_blocked.
//   3. JSON-schema output validation: when the caller asks for
//      response_format: {type: "json_schema"}, the reply is checked against the
//      schema; on failure the gateway asks the model once to repair it.

export type PiiKind = "email" | "phone" | "aadhaar" | "pan";
export type PiiCounts = Partial<Record<PiiKind, number>>;

const DEVANAGARI_ZERO = 0x0966;

/** Turns Devanagari digits (०१२३४५६७८९) into ASCII digits; everything else is unchanged. */
export function normalizeDigits(text: string): string {
  return text.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - DEVANAGARI_ZERO));
}

// Verhoeff checksum, which every valid Aadhaar number passes. Checking it means
// a random 12-digit order number is NOT mistaken for an Aadhaar number.
const D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7], [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3], [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7], [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function verhoeffValid(digits: string): boolean {
  let c = 0;
  const rev = digits.split("").reverse();
  for (let i = 0; i < rev.length; i++) c = D[c]![P[i % 8]![Number(rev[i])]!]!;
  return c === 0;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Aadhaar: 12 digits, first digit 2-9, often written 4-4-4 with spaces or dashes.
const AADHAAR = /(?<!\d)[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}(?!\d)/g;
// PAN: 5 letters, 4 digits, 1 letter. The 4th letter is the holder type (P = person, C = company...).
const PAN = /\b[A-Z]{3}[ABCFGHJLPT][A-Z]\d{4}[A-Z]\b/gi;
// Indian mobile: optional +91 / 91 / 0, then 10 digits starting 6-9 (spaces or dashes allowed).
const PHONE = /(?<![\d\w])(?:\+?91[\s-]?|0)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/g;

export interface Redaction {
  text: string;
  counts: PiiCounts;
}

/** Replaces PII in one string. Order matters: Aadhaar before phone, since both are digit runs. */
export function redactText(input: string): Redaction {
  const counts: PiiCounts = {};
  const bump = (k: PiiKind) => (counts[k] = (counts[k] ?? 0) + 1);
  let text = normalizeDigits(input);
  text = text.replace(EMAIL, () => (bump("email"), "[EMAIL]"));
  text = text.replace(AADHAAR, (m) => {
    const digits = m.replace(/\D/g, "");
    if (!verhoeffValid(digits)) return m;
    bump("aadhaar");
    return "[AADHAAR]";
  });
  text = text.replace(PAN, () => (bump("pan"), "[PAN]"));
  text = text.replace(PHONE, () => (bump("phone"), "[PHONE]"));
  // Keep the caller's original text (including Devanagari digits) when nothing was found.
  return Object.keys(counts).length ? { text, counts } : { text: input, counts };
}

function mergeCounts(a: PiiCounts, b: PiiCounts) {
  for (const [k, v] of Object.entries(b)) a[k as PiiKind] = (a[k as PiiKind] ?? 0) + (v ?? 0);
}

/** Redacts every text part of every message. Returns new messages; the input is not changed. */
export function redactMessages(messages: ChatMessage[]): { messages: ChatMessage[]; counts: PiiCounts } {
  const counts: PiiCounts = {};
  const out = messages.map((m) => {
    if (typeof m.content === "string") {
      const r = redactText(m.content);
      mergeCounts(counts, r.counts);
      return { ...m, content: r.text };
    }
    if (Array.isArray(m.content)) {
      return {
        ...m,
        content: m.content.map((part) => {
          if (typeof part.text !== "string") return part;
          const r = redactText(part.text);
          mergeCounts(counts, r.counts);
          return { ...part, text: r.text };
        }),
      };
    }
    return m;
  });
  return { messages: out, counts };
}

export function messageText(m: ChatMessage): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => (typeof p.text === "string" ? p.text : "")).join(" ");
  return "";
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Returns the first blocked topic mentioned in a user/system message, or null.
 * Matching is case-insensitive on word starts, so "crypto" also catches
 * "cryptocurrency" but not "encrypt". Works for Hindi words too (Unicode-aware).
 * Assistant and tool messages are not checked: they are not the caller's ask.
 */
export function findBlockedTopic(messages: ChatMessage[], topics: string[]): string | null {
  if (!topics.length) return null;
  const text = messages
    .filter((m) => m.role === "user" || m.role === "system" || m.role === "developer")
    .map(messageText)
    .join("\n");
  for (const topic of topics) {
    const t = topic.trim();
    if (!t) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escapeRe(t)}`, "iu");
    if (re.test(text)) return t;
  }
  return null;
}

// ---- JSON schema validation -------------------------------------------------
// A small validator for the subset of JSON Schema that structured-output APIs
// use: type, properties, required, additionalProperties, items, enum, const,
// minimum/maximum, minLength/maxLength, minItems/maxItems, anyOf.
// Returns a list of human-readable errors (empty = valid).

type Schema = Record<string, any>;

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function typeMatches(v: unknown, t: string): boolean {
  const actual = typeOf(v);
  return actual === t || (t === "number" && actual === "integer");
}

export function validateJson(value: unknown, schema: Schema, path = "$"): string[] {
  if (!schema || typeof schema !== "object") return [];
  const errors: string[] = [];
  if (schema.anyOf) {
    const ok = (schema.anyOf as Schema[]).some((s) => validateJson(value, s, path).length === 0);
    if (!ok) errors.push(`${path}: does not match any allowed shape`);
    return errors;
  }
  if (schema.type) {
    const types: string[] = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(value, t))) {
      return [`${path}: expected ${types.join(" or ")}, got ${typeOf(value)}`];
    }
  }
  if (schema.enum && !schema.enum.some((e: unknown) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
  }
  if ("const" in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: must be <= ${schema.maximum}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: longer than ${schema.maxLength}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: needs at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: at most ${schema.maxItems} items`);
    if (schema.items) value.forEach((v, i) => errors.push(...validateJson(v, schema.items, `${path}[${i}]`)));
  }
  if (typeOf(value) === "object") {
    const obj = value as Record<string, unknown>;
    for (const r of (schema.required as string[] | undefined) ?? []) if (!(r in obj)) errors.push(`${path}.${r}: is required`);
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    for (const [k, v] of Object.entries(obj)) {
      if (props[k]) errors.push(...validateJson(v, props[k], `${path}.${k}`));
      else if (schema.additionalProperties === false) errors.push(`${path}.${k}: is not allowed`);
    }
  }
  return errors;
}

/** Parses a model reply as JSON, tolerating ```json fences. Returns errors when it is not JSON. */
export function parseModelJson(content: string): { value?: unknown; error?: string } {
  const stripped = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  try {
    return { value: JSON.parse(stripped) };
  } catch (e) {
    return { error: `not valid JSON (${(e as Error).message.slice(0, 80)})` };
  }
}

/** The schema from response_format, if the caller asked for json_schema output. */
export function requestedSchema(responseFormat: unknown): Schema | null {
  const rf = responseFormat as { type?: string; json_schema?: { schema?: Schema } } | undefined;
  if (rf?.type !== "json_schema") return null;
  return rf.json_schema?.schema ?? {};
}

/** Checks a reply against the schema: parse errors and schema errors together. */
export function checkReply(content: string | null | undefined, schema: Schema): string[] {
  const parsed = parseModelJson(content ?? "");
  if (parsed.error) return [parsed.error];
  return validateJson(parsed.value, schema);
}

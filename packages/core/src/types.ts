// Minimal OpenAI chat-completions types. We only type the fields the gateway
// reads; everything else in a request or response is passed through untouched.

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool" | "developer";
  content?: string | null | Array<{ type: string; text?: string; [k: string]: unknown }>;
  name?: string;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  tools?: unknown[];
  tool_choice?: unknown;
  temperature?: number;
  max_tokens?: number;
  [k: string]: unknown;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

/** A team, as the gateway sees it. Money is integer micro-rupees (1 INR = 1,000,000). */
export interface Team {
  id: string;
  name: string;
  budgetInrMicro: number | null; // null = no budget
  budgetTokens: number | null;
  blockedTopics: string[];
  defaultPolicy: PolicyName;
  cache: CacheSettings;
  shadowProvider: string | null; // G3: also send each request here, compare, never return it
  ab: { provider: string; percent: number } | null; // bonus: send this % of "auto" traffic to one provider
}

export interface CacheSettings {
  enabled: boolean;
  threshold: number; // cosine similarity needed for a semantic hit (0-1)
  ttlSeconds: number;
}

export const DEFAULT_CACHE: CacheSettings = { enabled: true, threshold: 0.9, ttlSeconds: 3600 };

export interface ApiKeyRecord {
  id: string;
  teamId: string;
  keyPrefix: string;
  rpm: number;
  status: "active" | "revoked";
}

export type PolicyName = "cheapest" | "fastest" | "quality";

/** One attempt against one provider, recorded in the trace. */
export interface Attempt {
  provider: string;
  model: string;
  status: "ok" | "error" | "skipped";
  httpStatus?: number;
  error?: string;
  latencyMs: number;
}

/** What the guardrails did to one request. */
export interface GuardrailReport {
  pii?: Record<string, number>; // counts of redacted items by kind
  blockedTopic?: string;
  schema?: "valid" | "repaired" | "failed";
}

/** One row per request. Only ever holds redacted text. */
export interface Trace {
  requestId: string;
  teamId: string;
  keyId: string;
  route: string; // the model name the caller sent
  policy: PolicyName;
  provider: string | null; // provider that answered
  model: string | null;
  attempts: Attempt[];
  fallback: boolean; // true when a provider other than the first candidate answered
  stream: boolean;
  cache: "miss" | "exact" | "semantic";
  promptTokens: number;
  completionTokens: number;
  usageSource: "provider" | "estimate" | "none";
  costInrMicro: number;
  latencyMs: number; // total time in the gateway
  providerMs: number; // time spent waiting on providers
  overheadMs: number; // latencyMs - providerMs
  ttftMs: number | null; // time to first token, streams only
  status: number; // HTTP status we returned
  error?: string;
  sessionId?: string | null; // from X-Tomato-Session: groups an agent run's calls
  shadow?: boolean; // a shadow-traffic copy (G3), not returned to the caller
  abVariant?: string | null;
  promptRef?: string | null; // "name@version" when the prompt registry was used
  guardrails?: GuardrailReport;
  requestPreview?: string; // redacted, truncated
  responsePreview?: string; // redacted, truncated
  createdAt: string;
}

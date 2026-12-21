// OpenAI-style error bodies, so OpenAI SDKs surface our errors cleanly.

export class GatewayError extends Error {
  constructor(
    public status: number,
    message: string,
    public type: string = "invalid_request_error",
    public code: string | null = null,
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export function errorResponse(err: GatewayError, extraHeaders: Record<string, string> = {}): Response {
  return new Response(
    JSON.stringify({ error: { message: err.message, type: err.type, param: null, code: err.code } }),
    {
      status: err.status,
      headers: { "content-type": "application/json", ...err.headers, ...extraHeaders },
    },
  );
}

// OpenAI-style error bodies, so OpenAI SDKs surface our errors cleanly.

/** An error the gateway returns to the caller as an OpenAI-style error body. */
export class GatewayError extends Error {
  /**
   * @param status - HTTP status code to return.
   * @param message - Human-readable message shown to the caller.
   * @param type - OpenAI error type, e.g. "invalid_request_error" or "rate_limit_error".
   * @param code - Machine-readable code, e.g. "budget_exceeded", or null.
   * @param headers - Extra response headers, e.g. retry-after.
   */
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

/**
 * Turns a GatewayError into an HTTP response with an OpenAI-style JSON body.
 * @param err - The error to send.
 * @param extraHeaders - Headers to add, e.g. request id and rate-limit headers.
 * @returns The response.
 */
export function errorResponse(err: GatewayError, extraHeaders: Record<string, string> = {}): Response {
  return new Response(
    JSON.stringify({ error: { message: err.message, type: err.type, param: null, code: err.code } }),
    {
      status: err.status,
      headers: { "content-type": "application/json", ...err.headers, ...extraHeaders },
    },
  );
}

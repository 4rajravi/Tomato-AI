// Tiny Server-Sent Events helpers. An SSE stream is lines of "data: <json>"
// separated by blank lines, ending with "data: [DONE]".

/**
 * Splits an SSE byte stream into the payloads of its "data:" lines.
 * @param body - The response body.
 * @returns An async iterator of payload strings (JSON text, or "[DONE]").
 */
export async function* readSseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (line.startsWith("data:")) yield line.slice(5).trim();
      }
    }
    const last = buf.trim();
    if (last.startsWith("data:")) yield last.slice(5).trim();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Formats one SSE event.
 * @param data - A string (sent as is, e.g. "[DONE]") or an object (sent as JSON).
 * @returns The "data: ...\n\n" text.
 */
export function sseEvent(data: unknown): string {
  return `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
}

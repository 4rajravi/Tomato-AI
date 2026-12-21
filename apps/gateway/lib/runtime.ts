import { waitUntil } from "@vercel/functions";
import { getRuntime, type GatewayDeps } from "@tomato/core";

// Wires the framework-free core to Vercel: `defer` uses waitUntil, which keeps
// the function alive after the response is sent, so the trace, budget update,
// cache write and shadow call finish without delaying the caller.
export function gatewayDeps(): GatewayDeps {
  return { ...getRuntime(), defer: (p) => waitUntil(p) };
}

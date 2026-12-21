import { waitUntil } from "@vercel/functions";
import { getRuntime, type GatewayDeps } from "@tomato/core";

// Wires the framework-free core to Vercel: `defer` uses waitUntil, which keeps
// the function alive after the response is sent so the trace can be written.
export function gatewayDeps(): GatewayDeps {
  return { ...getRuntime(), defer: (p) => waitUntil(p) };
}

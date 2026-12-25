import { drainTraces, getRuntime, overview, recentTraces, spendByTeam } from "@tomato/core";
import { isAdminRequest } from "@/lib/admin-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Bonus: a minimal MCP server (Streamable HTTP transport, JSON responses only),
// so an MCP client such as Claude can ask "which team spent the most yesterday?".
// Auth: "Authorization: Bearer <ADMIN_PASSWORD>".
//
// Add it to a client as a remote MCP server at https://<host>/api/mcp.

const TOOLS = [
  {
    name: "spend_by_team",
    description: "Requests, tokens and spend in rupees per team over the last N hours.",
    inputSchema: { type: "object", properties: { hours: { type: "number", description: "Window in hours (default 24)" } } },
  },
  {
    name: "top_team_yesterday",
    description: "The team that spent the most yesterday (UTC), with its spend and request count.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "gateway_overview",
    description: "Request count, error rate, p50/p95 latency, gateway overhead, spend and cache hit rate over the last N hours.",
    inputSchema: { type: "object", properties: { hours: { type: "number" } } },
  },
  {
    name: "recent_errors",
    description: "The latest failed requests with provider, status and error message.",
    inputSchema: { type: "object", properties: { limit: { type: "number" } } },
  },
];

/**
 * Runs one MCP tool. Drains queued traces first so answers are current.
 * @param name - spend_by_team, top_team_yesterday, gateway_overview or recent_errors.
 * @param args - The tool's arguments (hours, limit).
 * @returns The tool's data.
 * @throws Error with JSON-RPC code -32602 for an unknown tool.
 */
async function callTool(name: string, args: Record<string, any>) {
  const rt = getRuntime();
  await drainTraces(rt.queue, rt.db).catch(() => 0);
  const hours = Math.min(24 * 31, Math.max(1, Number(args.hours ?? 24)));
  switch (name) {
    case "spend_by_team":
      return spendByTeam(rt.db, hours);
    case "top_team_yesterday": {
      const rows = await rt.db.query(
        `SELECT tr.team_id, coalesce(t.name, tr.team_id) AS name, sum(tr.cost_inr_micro) AS cost, count(*) AS requests
           FROM traces tr LEFT JOIN teams t ON t.id = tr.team_id
          WHERE tr.created_at >= date_trunc('day', now()) - interval '1 day' AND tr.created_at < date_trunc('day', now()) AND NOT tr.shadow
          GROUP BY 1, 2 ORDER BY cost DESC NULLS LAST LIMIT 1`,
      );
      const r = rows[0];
      return r ? { teamId: r.team_id, name: r.name, spendInr: Number(r.cost ?? 0) / 1e6, requests: Number(r.requests) } : { message: "No traffic yesterday." };
    }
    case "gateway_overview":
      return overview(rt.db, hours);
    case "recent_errors": {
      const rows = await recentTraces(rt.db, { errorsOnly: true, limit: Math.min(50, Number(args.limit ?? 10)) });
      return rows.map((t) => ({ requestId: t.request_id, at: t.created_at, team: t.team_id, status: t.status, provider: t.provider, error: t.error }));
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  }
}

type RpcRequest = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: any };

/**
 * Answers one JSON-RPC request: initialize, ping, tools/list or tools/call.
 * @param msg - The request.
 * @returns The JSON-RPC result.
 * @throws Error with code -32601 for an unknown method.
 */
async function handle(msg: RpcRequest) {
  switch (msg.method) {
    case "initialize":
      return {
        protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "tomato-gateway", version: "0.1.0" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      try {
        const result = await callTool(msg.params?.name, msg.params?.arguments ?? {});
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (e) {
        if ((e as any).code) throw e;
        return { content: [{ type: "text", text: String((e as Error).message) }], isError: true };
      }
    }
    default:
      throw Object.assign(new Error(`Method not found: ${msg.method}`), { code: -32601 });
  }
}

/**
 * POST /api/mcp: the MCP server (JSON-RPC over HTTP). Needs the admin password as a bearer token or the admin cookie.
 * @param req - One JSON-RPC message or a batch.
 * @returns The JSON-RPC reply (or replies), 202 when only notifications were sent, or 401.
 */
export async function POST(req: Request) {
  if (!(await isAdminRequest(req))) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "www-authenticate": "Bearer" } });
  const body = (await req.json().catch(() => null)) as RpcRequest | RpcRequest[] | null;
  if (!body) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  const batch = Array.isArray(body) ? body : [body];
  const out = [];
  for (const msg of batch) {
    if (msg.id === undefined || msg.id === null) continue; // notification: no reply
    try {
      out.push({ jsonrpc: "2.0", id: msg.id, result: await handle(msg) });
    } catch (e) {
      out.push({ jsonrpc: "2.0", id: msg.id, error: { code: (e as any).code ?? -32603, message: (e as Error).message } });
    }
  }
  if (!out.length) return new Response(null, { status: 202 });
  return Response.json(Array.isArray(body) ? out : out[0]);
}

/**
 * GET /api/mcp: not supported, since this server has no event stream.
 * @returns 405.
 */
export function GET() {
  return new Response("This MCP server only answers POST (no server-sent stream).", { status: 405, headers: { allow: "POST" } });
}

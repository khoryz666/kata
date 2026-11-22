// /mcp: Kata's remote MCP server, for Claude (claude.ai and Claude Desktop custom connectors,
// Claude Code). It plans, simulates, exports and saves programs; it never approves or runs them.
// The protocol and the tools are in _lib/mcp.ts; signing in is OAuth 2.1 through Supabase Auth
// (/.well-known/oauth-protected-resource names it).

import { handleMcp } from "./_lib/mcp.js";
import { connectorCaller, supabaseStore } from "./_lib/mcp-store.js";
import { json } from "./_lib/http.js";
import { allow } from "./_lib/ratelimit.js";
import { supabaseConfigured } from "./_lib/supabase.js";

async function serve(req: Request): Promise<Response> {
  if (!supabaseConfigured()) return json({ error: "unconfigured" }, 503);
  return handleMcp(req, {
    authenticate: connectorCaller,
    store: supabaseStore,
    allow: (c) => allow("mcp", c.userId, 120, 600),
  });
}

export const POST = serve;
export const GET = serve;
export const DELETE = serve;

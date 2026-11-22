// GET /.well-known/oauth-protected-resource (RFC 9728): how a client such as Claude signs in to use
// the MCP server at /mcp. The authorization server is Supabase Auth's OAuth 2.1 server, so Kata
// users sign in with their own accounts and approve Claude on Kata's consent page (/oauth/consent).

import { json } from "./_lib/http.js";

export function GET(req: Request): Response {
  const supabase = process.env.SUPABASE_URL;
  if (!supabase) return json({ error: "unconfigured" }, 503);
  const origin = new URL(req.url).origin;
  return json(
    {
      resource: `${origin}/mcp`,
      authorization_servers: [`${supabase.replace(/\/$/, "")}/auth/v1`],
      bearer_methods_supported: ["header"],
      resource_name: "Kata by Seventh Axis",
      resource_documentation: `${origin}/studio`,
    },
    200,
    { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" },
  );
}

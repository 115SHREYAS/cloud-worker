import { McpConnectionSchema, type McpConnection } from "@cloud-worker/shared";
import { parse as parseToml } from "smol-toml";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Import only connection metadata. Never upload the file, resolve environment
// references, or carry a credential from a local config to a remote endpoint.
export function importMcpConnections(source: string, toml: boolean) {
  let config: unknown;
  try {
    config = toml ? parseToml(source) : JSON.parse(source);
  } catch {
    throw new Error("Choose a valid MCP JSON file or Codex config.toml.");
  }
  const servers = record(config) && (config.mcpServers ?? config.mcp_servers ?? config.mcp);
  if (!record(servers)) throw new Error("No MCP server section found.");
  const connections: McpConnection[] = [];
  let skipped = 0;
  for (const [name, server] of Object.entries(servers)) {
    if (!record(server) || server.command || server.type === "stdio" || server.type === "sse" || server.type === "local") {
      skipped++;
      continue;
    }
    const headers = server.headers ?? server.http_headers ?? server.env_http_headers;
    const keys = record(headers) ? Object.keys(headers).map((key) => key.toLowerCase()) : [];
    const auth = keys.includes("context7_api_key") ? "context7_api_key" : keys.includes("x-api-key") ? "x-api-key"
      : keys.includes("authorization") || server.bearer_token_env_var ? "bearer" : "none";
    const connection = McpConnectionSchema.safeParse({ name: name.toLowerCase(), url: server.url ?? server.serverUrl, auth });
    if (connection.success) connections.push(connection.data);
    else skipped++;
  }
  if (!connections.length) throw new Error("No supported HTTPS servers found. Local commands and legacy SSE are unsupported.");
  return { connections, skipped };
}

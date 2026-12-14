import assert from "node:assert/strict";
import { test } from "node:test";
import { importMcpConnections } from "./mcp-import";

test("detects Codex auth across both header tables without importing values", () => {
  const config = `[mcp_servers.docs]
url = "https://example.com/mcp"
http_headers = { Accept = "application/json" }
env_http_headers = { X-API-Key = "PRIVATE_TOKEN" }`;
  assert.deepEqual(importMcpConnections(config, true).connections, [
    { name: "docs", url: "https://example.com/mcp", auth: "x-api-key" },
  ]);
});

test("imports reviewed HTTPS metadata without commands, environment values, or tokens", () => {
  const result = importMcpConnections(JSON.stringify({ mcpServers: {
    Docs: { url: "https://example.com/mcp", headers: { Authorization: "Bearer SECRET" } },
    cmd: { command: "node", url: "https://example.com/mcp" },
    local: { url: "http://localhost:3000" },
  } }), false);
  assert.deepEqual(result, { connections: [{ name: "docs", url: "https://example.com/mcp", auth: "bearer" }], skipped: 2 });
  assert.deepEqual(importMcpConnections('[mcp_servers.docs]\nurl = "https://example.com/mcp"\nbearer_token_env_var = "SECRET"', true),
    { connections: result.connections, skipped: 0 });
  assert.equal(importMcpConnections('{"mcp":{"docs":{"type":"remote","url":"https://example.com/mcp"}}}', false).connections[0]?.auth, "none");
});

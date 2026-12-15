import { readFile } from "node:fs/promises";
import type { SandboxManager } from "./sandbox";

export type McpEndpoint = { name: string; url: string };

export async function startMcpRelay(
  vm: SandboxManager, key: string, timeoutMs: number, onStdout: (data: string) => void,
) {
  const path = "/home/user/.cloud-worker/mcp-relay.mjs";
  await vm.writeFile(path, await readFile(new URL("./agent/mcp-relay.mjs", import.meta.url), "utf8"));
  return vm.sandbox.commands.run("node " + path, {
    cwd: "/home/user", envs: { CW_MCP_KEY: key }, background: true, stdin: true, timeoutMs, onStdout,
  });
}

export function mcpEnvironment(servers?: McpEndpoint[]): Record<string, string> {
  if (!servers?.length) return {};
  return {
    CW_MCP_CONFIG: JSON.stringify({ mcpServers: Object.fromEntries(
      servers.map(({ name, url }) => [name, { type: "http", url }]),
    ) }),
  };
}
